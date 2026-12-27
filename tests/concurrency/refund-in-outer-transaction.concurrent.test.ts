/**
 * createSalesOrderRefund INSIDE A CALLER'S TRANSACTION, against a real database. `cancelWithRefund` (lib/domain/returns/cancel-with-refund.ts)
 * makes several refunds and other writes in one transaction and relies on this: its own "transactions" are then savepoints of the caller's, and
 * nothing of any refund survives when the caller's transaction is rolled back. The order's revenue is deferred first, so the refund's second
 * step (the reversal staging and the restock) runs inside the caller's transaction too.
 */
import './scratch-database-setup'
import './no-warehouse-connected'

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'

import type { Prisma } from '@/app/generated/prisma/client'
import { accountingSettings } from './shop-refund-fixtures'
import { withWorld, type World } from './return-case-goods-in-fixtures'

const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'
const world = { lines: [5], layers: [{ wh: 'A' as const, qty: 5, cost: 4 }], caseKind: 'none' as const }

class Abort extends Error {}

/** Everything a refund of this order can write. Read through `client`, so it can be read from inside the caller's transaction too. */
async function traces(w: World, client: Prisma.TransactionClient | World['db']) {
  const orderId = w.s.orderId
  const productIds = [...new Set(w.s.parts.map((part) => part.productId))]
  const refunds = await client.salesOrderRefund.findMany({ where: { orderId }, orderBy: { id: 'asc' }, include: { lines: { orderBy: { id: 'asc' } } } })
  const refundIds = refunds.map((refund) => refund.id)
  const byProduct = { where: { productId: { in: productIds } }, orderBy: { id: 'asc' as const } }
  return JSON.parse(JSON.stringify({
    order: await client.salesOrder.findUniqueOrThrow({ where: { id: orderId } }),
    refunds,
    journals: await client.accountingSyncLog.findMany({ where: { referenceId: { in: [orderId, ...refundIds] } }, orderBy: { id: 'asc' } }),
    outbox: await client.integrationOutbox.findMany({ where: { payloadJson: { path: ['orderId'], equals: orderId } }, orderBy: { id: 'asc' } }),
    tasks: await client.wmsOperatorTask.findMany({ where: { orderId }, orderBy: { id: 'asc' } }),
    activity: await client.activityLog.findMany({ where: { entityId: { in: [orderId, ...refundIds] } }, orderBy: { id: 'asc' } }),
    stock: await client.stockLevel.findMany(byProduct),
    layers: await client.costLayer.findMany(byProduct),
    movements: await client.stockMovement.findMany(byProduct),
    allocations: await client.orderAllocation.findMany({ where: { orderId }, orderBy: { id: 'asc' } }),
    cogs: await client.cogsSubledgerMovement.findMany({ where: { sourceRef: { in: [orderId, ...refundIds] } }, orderBy: { id: 'asc' } }),
  })) as {
    order: { revenueDeferredDate: string | null; refundStatus: string }
    refunds: Array<{ accountingRetrySyncs: unknown }>
    outbox: unknown[]; tasks: unknown[]; movements: unknown[]; journals: unknown[]; activity: unknown[]
  }
}

/** A shop order pushed to a warehouse, so that a refund raises both operator tasks. */
async function linkOrder(w: World) {
  const ref = randomUUID().slice(0, 12)
  await w.db.shoppingOrderLink.create({ data: { orderId: w.s.orderId, connector: 'woocommerce', externalOrderId: ref, externalOrderNumber: ref } })
  await w.db.wmsOrderPushLink.create({ data: { orderId: w.s.orderId, connector: 'mintsoft', state: 'SYNCED', externalOrderId: ref, externalOrderNumber: ref } })
  return async () => { await w.db.wmsOperatorTask.deleteMany({ where: { orderId: w.s.orderId } }) }
}

function refundCall(w: World, client: Prisma.TransactionClient, qty: number, extra: Record<string, unknown> = {}) {
  return w.rig.createSalesOrderRefund(client, {
    orderId: w.s.orderId,
    lines: [{ lineId: w.lines[0]!, productId: w.s.productId, description: 'sh', qty, totalBase: qty * 10, totalForeign: qty * 10 }],
    reason: 'outer transaction', creditNotePrefix: `OT${w.s.orderId.slice(-6)}-`, accountingSettings, activeAccountingConnector: 'xero',
    deriveSaleLineNetsFromStoredBalance: true,
    ...extra,
  })
}

async function made(promise: ReturnType<typeof refundCall>) {
  const result = await promise
  assert.equal(result.success, true, result.success ? '' : result.error)
  if (!result.success) throw new Error('unreachable')
  assert.equal(result.accountingWarning, undefined, 'the staging ran inside the transaction')
  return result
}

/**
 * Runs `body` in one transaction that is then rolled back. `body` makes refunds and ends by throwing Abort.
 * Returns what the order looked like before, inside the transaction just before the throw, and after.
 */
async function rolledBack(w: World, body: (tx: Prisma.TransactionClient) => Promise<void>) {
  const before = await traces(w, w.db)
  let inside: Awaited<ReturnType<typeof traces>> | undefined
  await assert.rejects(() => w.db.$transaction(async (tx) => {
    try {
      await body(tx)
    } catch (error) {
      if (!(error instanceof Abort)) throw error
      inside = await traces(w, tx)
      // Another connection sees none of it: the refund committed nothing of its own.
      assert.deepEqual(await traces(w, w.db), before, 'visible outside before the outer transaction ended')
      throw error
    }
  }, { maxWait: 30_000, timeout: 60_000 }), Abort)
  assert.deepEqual(await traces(w, w.db), before, 'something of the refunds survived the rollback')
  return { before, inside: inside! }
}

test('units not sent: the first refund and its staging are rolled back when the second is refused', { skip }, async () => {
  await withWorld(world, async (w) => {
    const unlink = await linkOrder(w)
    try {
      await w.batch()
      assert.ok((await traces(w, w.db)).order.revenueDeferredDate, 'the revenue is deferred')
      const { inside } = await rolledBack(w, async (tx) => {
        await made(refundCall(w, tx, 2))
        const second = await refundCall(w, tx, 9)
        assert.equal(second.success, false)
        throw new Abort()
      })
      assert.equal(inside.refunds.length, 1)
      assert.ok(inside.refunds[0]!.accountingRetrySyncs, 'the reversal journals were staged inside the transaction')
      assert.equal(inside.outbox.length, 1, 'the release backstop')
      assert.equal(inside.tasks.length, 2, 'the warehouse task and the shop task')
    } finally { await unlink() }
  })
})

const WAITS_FOR_THE_FIRST = 'A previous refund on this order has unresolved accounting and must be retried before another refund can be created.'

test('a refund that throws after writing its rows takes only itself back, and nothing is left when the caller rolls back', { skip }, async () => {
  await withWorld(world, async (w) => {
    const unlink = await linkOrder(w)
    try {
      // No revenue deferred yet: here two refunds can be made one after the other in one transaction.
      let rows = 0
      const { inside } = await rolledBack(w, async (tx) => {
        await made(refundCall(w, tx, 2))
        await assert.rejects(() => refundCall(w, tx, 1, {
          returnCaseRequest: {
            discountable: [true],
            check: async () => null,
            apply: async (inner: Prisma.TransactionClient) => {
              rows = await inner.salesOrderRefund.count({ where: { orderId: w.s.orderId } })
              throw new Error('after the rows')
            },
          },
        }), /after the rows/)
        // The transaction is still usable: the second refund's savepoint took only its own writes back.
        assert.equal(await tx.salesOrderRefund.count({ where: { orderId: w.s.orderId } }), 1)
        await made(refundCall(w, tx, 1))
        throw new Abort()
      })
      assert.equal(rows, 2)
      assert.equal(inside.refunds.length, 2)
    } finally { await unlink() }
  })
})

test('a whole refund of a deferred order: the released deferral and everything else come back', { skip }, async () => {
  await withWorld(world, async (w) => {
    const unlink = await linkOrder(w)
    try {
      await w.batch()
      const { inside } = await rolledBack(w, async (tx) => {
        await made(refundCall(w, tx, 5))
        throw new Abort()
      })
      assert.equal(inside.order.refundStatus, 'FULL')
      assert.equal(inside.order.revenueDeferredDate, null, 'the staging released the deferral inside the transaction')
    } finally { await unlink() }
  })
})

test('a deferred order takes no second refund in the same transaction: the first is not handed off yet', { skip }, async () => {
  await withWorld(world, async (w) => {
    await w.batch()
    await rolledBack(w, async (tx) => {
      await made(refundCall(w, tx, 2))
      const second = await refundCall(w, tx, 1)
      assert.deepEqual(second, { success: false, error: WAITS_FOR_THE_FIRST })
      throw new Abort()
    })
  })
})

test('a staging that fails inside the caller\'s transaction leaves it usable, and rolls back with it', { skip }, async () => {
  await withWorld(world, async (w) => {
    await w.batch()
    const broken = new Proxy(accountingSettings as object, {
      get: (target, key) => { if (key === 'inventoryAccount' || key === 'unearnedRevenueAccount' || key === 'transitAccount') throw new Error('settings unavailable'); return Reflect.get(target, key) },
    }) as never
    const { inside } = await rolledBack(w, async (tx) => {
      const result = await refundCall(w, tx, 2, { accountingSettings: broken })
      assert.equal(result.success, true)
      assert.ok(result.success && result.accountingWarning, 'the staging failed')
      assert.equal(await tx.salesOrderRefund.count({ where: { orderId: w.s.orderId } }), 1)
      throw new Abort()
    })
    assert.equal(inside.refunds[0]!.accountingRetrySyncs, null)
  })
})

test('returned units: the restock is rolled back with the refund', { skip }, async () => {
  await withWorld(world, async (w) => {
    await w.batch(); await w.ship(); await w.batch()
    const { before, inside } = await rolledBack(w, async (tx) => {
      await made(refundCall(w, tx, 2, { returnWarehouseId: w.warehouses.returns }))
      const second = await refundCall(w, tx, 9, { returnWarehouseId: w.warehouses.returns })
      assert.equal(second.success, false)
      throw new Abort()
    })
    assert.equal(inside.movements.length, before.movements.length + 1, 'the units went back into stock inside the transaction')
  })
})
