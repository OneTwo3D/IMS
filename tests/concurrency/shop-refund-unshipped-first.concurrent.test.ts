import './scratch-database-setup' // FIRST: refuses to load unless the scratch DB was verified
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test, { mock } from 'node:test'
import { withShopOrder, type ShopRefundScenario } from './shop-refund-fixtures'

/**
 * A SHOP refund cancels units that have not shipped first, except those a logged return covers. Against a real Postgres, through the app's
 * own allocation, shipment, daily batch, refund, retry, returns-inbox restock and netting code. 5 ordered at 10, cost 4.
 * Gated behind RUN_DB_CONCURRENCY_TESTS=1.
 */

const skip = process.env.RUN_DB_CONCURRENCY_TESTS !== '1'

mock.module('next/cache', { namedExports: { revalidatePath: () => undefined } })
mock.module('@/lib/auth/server', {
  namedExports: {
    requirePermission: async () => ({ user: { role: 'ADMIN' } }),
    requireInternalUser: async () => ({ user: { role: 'ADMIN' } }),
  },
})

test.after(async () => {
  if (skip) return
  const { db } = await import('@/lib/db')
  await db.$disconnect()
})

/** A1 and A2, then 3 of 5 ship and are journaled. */
async function threeShipped(s: ShopRefundScenario) {
  await s.batch()
  await s.ship(3)
  await s.batch()
}

for (const kit of [false, true]) {
  test(`returns in transit, ${kit ? 'kit' : 'single product'}: a refund that adopted a restocked parcel still owes the two unshipped units`, { skip }, async () => {
    await withShopOrder({ kit, transit: true }, async (s) => {
      await threeShipped(s)
      await s.arrive(1)
      const result = await s.refund(1)
      assert.equal(await s.db.salesOrderRefundInboxAdoption.count({ where: { refundId: result.createdRefund.id } }), kit ? 2 : 1, 'PRECONDITION: the refund adopted the arrival')
      assert.deepEqual(await s.netted(), [0], 'the unit came back, so it cancels no demand')
      await s.ship()
      assert.equal(await s.shippedUnits(), 5, 'both owed units were drafted and dispatched')
      await s.batch()
      assert.deepEqual(await s.balances(), { unearned: 0, allocated: 0, cogs: 20, sales: 40 })
      // The adopted unit's cost stays expensed (the reclass task asks a person to move it).
      assert.equal((await s.activity('refund_adoption_reclass_owed')).length + (await s.activity('refund_adopted_returns_inbox')).length >= 1, true)
    })
  })
}

test('a refund that adopts its arrival in Retry Accounting does not end the peg while units are still owed', { skip }, async () => {
  await withShopOrder({ stock: 3 }, async (s) => {
    await s.batch()
    await s.ship(3)
    await s.batch()
    const suffix = randomUUID()
    const supplier = await s.db.supplier.create({ data: { name: `shop peg ${suffix}` }, select: { id: true } })
    const po = await s.db.purchaseOrder.create({
      data: {
        reference: `SHP-${suffix.slice(0, 12)}`, supplierId: supplier.id, status: 'PO_SENT', currency: 'GBP', fxRateToBase: 1,
        subtotalForeign: 8, subtotalBase: 8, totalForeign: 8, totalBase: 8, destinationWarehouseId: s.mainId,
        lines: { create: [{ productId: s.productId, qty: 2, unitCostForeign: 4, unitCostBase: 4, totalForeign: 8, totalBase: 8 }] },
      },
      select: { id: true, lines: { select: { id: true } } },
    })
    try {
      const pegging = await import('@/app/actions/pegging')
      const pegService = await import('@/lib/domain/sales/peg-service')
      assert.deepEqual(await pegging.createPeg({ salesOrderLineId: s.lineId, purchaseOrderLineId: po.lines[0]!.id, qty: 2 }), { success: true })
      const peg = () => s.db.salesOrderLinePeg.findFirstOrThrow({ where: { salesOrderLineId: s.lineId } })

      const refundId = await s.refundFailingStaging(1)
      await s.arrive(1)
      await s.retry(refundId)
      assert.equal(await s.db.salesOrderRefundInboxAdoption.count({ where: { refundId } }), 1, 'PRECONDITION: the retry adopted the arrival')
      assert.deepEqual(await s.netted(), [0])
      await pegService.sweepPegs(s.db)
      assert.equal((await peg()).endedAt, null)

      // One unit lands: the pegged order takes it, and is still owed the other.
      const land = async () => {
        await s.db.purchaseOrderLine.update({ where: { id: po.lines[0]!.id }, data: { qtyReceived: { increment: 1 } } })
        await s.addStock(1)
        await s.rig.allocateSalesOrder(s.db, { orderId: s.orderId, capPeggedLines: true } as never)
        await pegService.sweepPegs(s.db)
      }
      await land()
      assert.equal((await peg()).endedAt, null, 'one unit is still owed, so the peg stays')
      await land()
      assert.equal((await peg()).endReason, 'FULLY_ALLOCATED')
    } finally {
      await s.db.salesOrderLinePeg.deleteMany({ where: { purchaseOrderLineId: po.lines[0]!.id } })
      await s.db.purchaseOrderLine.deleteMany({ where: { poId: po.id } })
      await s.db.activityLog.deleteMany({ where: { entityId: po.id } })
      await s.db.purchaseOrder.delete({ where: { id: po.id } })
      await s.db.supplier.delete({ where: { id: supplier.id } })
    }
  })
})
